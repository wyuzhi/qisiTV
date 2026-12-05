import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { chromium, type Browser } from "playwright";
import { createModelChannel, defaultConfig } from "@/stores/use-config-store";
import { readAppGlobalsSource } from "./helpers/app-styles";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
const version = readFileSync(new URL("../../VERSION", import.meta.url), "utf8").trim();

let balanceCny = "28.50";
let checkoutCalls: Array<Record<string, unknown>> = [];
let statusCalls: string[] = [];
let reconcileCalls = 0;
let orderStatus = "pending";
let orderSettled = false;
let statusResponseMode: "ok" | "fail-once-503" | "not-found-404" | "invalid-502" = "ok";
let checkoutQrExpiresAt = "";

function futureIso(minutes = 15) {
    return new Date(Date.now() + minutes * 60_000).toISOString();
}

beforeEach(() => {
    balanceCny = "28.50";
    checkoutCalls = [];
    statusCalls = [];
    reconcileCalls = 0;
    orderStatus = "pending";
    orderSettled = false;
    statusResponseMode = "ok";
    checkoutQrExpiresAt = futureIso(15);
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
            if (path.endsWith("/beeftv/connection/topup/info")) {
                return ok({
                    currency: "CNY",
                    enableOnlineTopup: true,
                    payMethods: [
                        { type: "wxpay", name: "微信支付", minTopup: 20, inlineQr: true },
                        { type: "alipay", name: "支付宝", minTopup: 20 },
                    ],
                    minTopup: 20,
                    maxTopup: 100000,
                    amountOptions: [50, 100, 200, 500],
                    bonusEnabled: false,
                    enableCardTopup: false,
                    balanceCny,
                });
            }
            if (path.endsWith("/beeftv/connection/topup/checkout")) {
                const body = (await req.json()) as Record<string, unknown>;
                checkoutCalls.push(body);
                return ok({
                    tradeNo: "WXTINLINEQRTEST001",
                    paymentMethod: "wxpay",
                    amount: { currency: "CNY", value: `${Number(body.amount || 100).toFixed(2)}` },
                    credit: { currency: "CNY", value: `${Number(body.amount || 100).toFixed(2)}` },
                    qrCodeUrl: "weixin://wxpay/bizpayurl?pr=desktopmodalqr01",
                    qrExpiresAt: checkoutQrExpiresAt,
                    opened: true,
                });
            }
            if (path.endsWith("/beeftv/connection/topup/status")) {
                const tradeNo = url.searchParams.get("tradeNo") || "";
                statusCalls.push(tradeNo);
                if (statusResponseMode === "not-found-404") {
                    return Response.json({ code: 404, reason: "not_found", msg: "route not found" }, { status: 404 });
                }
                if (statusResponseMode === "invalid-502") {
                    return Response.json({ code: 502, reason: "topup_status_invalid", msg: "missing status" }, { status: 502 });
                }
                if (statusResponseMode === "fail-once-503" && statusCalls.length === 1) {
                    return Response.json({ code: 503, reason: "unavailable", msg: "temporary db error" }, { status: 503 });
                }
                if (orderSettled) balanceCny = "128.50";
                return ok({
                    tradeNo,
                    status: orderStatus,
                    settled: orderSettled,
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
            if (path.endsWith("/beeftv/connection/topup/reconcile")) {
                reconcileCalls += 1;
                if (orderSettled) balanceCny = "128.50";
                return ok({
                    status: orderStatus,
                    credited: false,
                    settled: orderSettled,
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
            if (path.endsWith("/beeftv/connection")) {
                return ok({
                    state: "connected",
                    hasCredential: true,
                    balance: "available",
                    balanceCny,
                    account: { id: "u-1", display_name: "测试账号", email: "tester@example.com" },
                });
            }
            if (path.endsWith("/workspace/model-config")) return ok({ config: savedConfig, revision: 1 });
            if (path.endsWith("/workspace/network-proxy")) return ok({ mode: "direct", effectiveMode: "direct", restartPending: false });
            if (path.endsWith("/workspace/plugins/builtin")) return ok({ plugins: [] });
            if (path.endsWith("/workspace/plugins")) return ok({ plugins: [] });
            if (path.endsWith("/workspace/models")) return ok({ models: [] });
            if (path.startsWith("/api/")) return ok({});
            return new Response(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/harness.css"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`, {
                headers: { "Content-Type": "text/html; charset=utf-8" },
            });
        },
    });
    const chromePaths = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/usr/bin/chromium",
        "/usr/bin/google-chrome",
    ];
    const executablePath = chromePaths.find((candidate) => existsSync(candidate));
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
}, 30000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
});

async function openWeChatQRModal() {
    const context = await browser.newContext({
        viewport: { width: 960, height: 760 },
        timezoneId: "Asia/Shanghai",
    });
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(server.url.toString());
    await page.getByRole("button", { name: "BeefTV 账户：测试账号", exact: true }).click();
    const modal = page.locator(".account-settings-modal");
    await modal.waitFor();
    await modal.getByRole("button", { name: "微信支付" }).click();
    await modal.getByRole("button", { name: /^充\s*值$/ }).click();
    const checkoutDialog = page.locator(".account-checkout-modal");
    await checkoutDialog.waitFor();
    return { context, page, modal, checkoutDialog };
}

test("inline WeChat Pay QR renders inside desktop modal, persists across dismiss, and settles via lightweight status poll", async () => {
    const { context, page, modal, checkoutDialog } = await openWeChatQRModal();
    try {
        await checkoutDialog.getByText("点击立即支付后将在弹窗内直接展示微信付款码。").waitFor();
        await checkoutDialog.getByRole("button", { name: /^立\s*即\s*支\s*付$/ }).click();
        await checkoutDialog.getByText("微信扫码支付", { exact: true }).waitFor();
        await checkoutDialog.getByText("WXTINLINEQRTEST001").waitFor();
        await checkoutDialog.getByText("有效期至", { exact: true }).waitFor();

        // QR SVG renders inside white quiet-zone box without browser reopen button.
        expect(await checkoutDialog.getByRole("button", { name: "重新打开支付页" }).count()).toBe(0);
        const qrMetrics = await checkoutDialog.locator(".account-checkout-qr-box").evaluate((box) => {
            const svg = box.querySelector("svg");
            const boxStyle = getComputedStyle(box);
            const svgStyle = svg ? getComputedStyle(svg) : null;
            const container = box.closest(".ant-modal-container") as HTMLElement;
            return {
                hasSvg: Boolean(svg),
                svgWidth: svgStyle?.width,
                svgHeight: svgStyle?.height,
                bg: boxStyle.backgroundColor,
                scrollOverflow: container.scrollWidth > container.clientWidth,
            };
        });
        expect(qrMetrics).toEqual({
            hasSvg: true,
            svgWidth: "184px",
            svgHeight: "184px",
            bg: "rgb(255, 255, 255)",
            scrollOverflow: false,
        });

        // Narrow viewport has zero horizontal overflow.
        await page.setViewportSize({ width: 360, height: 740 });
        const narrowOverflow = await checkoutDialog.locator(".ant-modal-container").evaluate((el) => el.scrollWidth > el.clientWidth);
        expect(narrowOverflow).toBe(false);
        await page.setViewportSize({ width: 960, height: 760 });

        // Dismissing and reopening restores stored QR code without duplicate checkout.
        await checkoutDialog.getByRole("button", { name: "稍后查看" }).click();
        await checkoutDialog.waitFor({ state: "hidden" });
        await modal.getByText("待确认订单 WXTINLINEQRTEST001").waitFor();
        await modal.getByRole("button", { name: "继续查看" }).click();
        await checkoutDialog.getByRole("img", { name: "微信支付二维码" }).waitFor();
        expect(checkoutCalls).toEqual([{ paymentMethod: "wxpay", amount: 100 }]);

        // Simulate webhook settlement: lightweight status polling auto-closes modal and updates balance without calling reconcile.
        orderStatus = "success";
        orderSettled = true;
        await checkoutDialog.waitFor({ state: "hidden", timeout: 8000 });
        await modal.getByText("¥ 128.50").waitFor();
        expect(statusCalls.length).toBeGreaterThanOrEqual(1);
        expect(statusCalls[0]).toBe("WXTINLINEQRTEST001");
        expect(reconcileCalls).toBe(0);
    } finally {
        await context.close();
    }
}, 30000);

test("transient 503 on status polling stays on lightweight status endpoint without degrading to reconcile", async () => {
    statusResponseMode = "fail-once-503";
    orderStatus = "success";
    orderSettled = true;
    const { context, modal, checkoutDialog } = await openWeChatQRModal();
    try {
        await checkoutDialog.getByRole("button", { name: /^立\s*即\s*支\s*付$/ }).click();
        await checkoutDialog.getByText("微信扫码支付", { exact: true }).waitFor();

        // First status poll gets 503 (must NOT call reconcile); second status poll settles cleanly.
        await checkoutDialog.waitFor({ state: "hidden", timeout: 10000 });
        await modal.getByText("¥ 128.50").waitFor();
        expect(statusCalls.length).toBeGreaterThanOrEqual(2);
        expect(reconcileCalls).toBe(0);
    } finally {
        await context.close();
    }
}, 30000);

test("404 on status endpoint gracefully falls back to reconcile on older servers", async () => {
    statusResponseMode = "not-found-404";
    orderStatus = "success";
    orderSettled = true;
    const { context, modal, checkoutDialog } = await openWeChatQRModal();
    try {
        await checkoutDialog.getByRole("button", { name: /^立\s*即\s*支\s*付$/ }).click();
        await checkoutDialog.getByText("微信扫码支付", { exact: true }).waitFor();

        await checkoutDialog.waitFor({ state: "hidden", timeout: 8000 });
        await modal.getByText("¥ 128.50").waitFor();
        expect(statusCalls.length).toBe(1);
        expect(reconcileCalls).toBeGreaterThanOrEqual(1);
    } finally {
        await context.close();
    }
}, 30000);

test("settled=true closes modal and updates balance even when status string is expired, and expired QR offers regeneration", async () => {
    orderStatus = "expired";
    orderSettled = true;
    const { context, modal, checkoutDialog } = await openWeChatQRModal();
    try {
        await checkoutDialog.getByRole("button", { name: /^立\s*即\s*支\s*付$/ }).click();
        await checkoutDialog.waitFor({ state: "hidden", timeout: 8000 });
        await modal.getByText("¥ 128.50").waitFor();
        expect(reconcileCalls).toBe(0);
    } finally {
        await context.close();
    }

    // Expired QR code renders regeneration button and clicking it creates a fresh order without expired tradeNo.
    orderStatus = "pending";
    orderSettled = false;
    checkoutCalls = [];
    checkoutQrExpiresAt = new Date(Date.now() - 60_000).toISOString();
    const expiredRun = await openWeChatQRModal();
    try {
        await expiredRun.checkoutDialog.getByRole("button", { name: /^立\s*即\s*支\s*付$/ }).click();
        const regenButton = expiredRun.checkoutDialog.getByRole("button", { name: "重新生成二维码" });
        await regenButton.waitFor();
        await expiredRun.checkoutDialog.getByText(/微信付款码已过期/).waitFor();

        checkoutQrExpiresAt = futureIso(15);
        await regenButton.click();
        await regenButton.waitFor({ state: "hidden", timeout: 8000 });
        await expiredRun.checkoutDialog.getByText(/请使用微信扫一扫完成付款/).waitFor();
        expect(checkoutCalls.length).toBe(2);
        expect(checkoutCalls[1]?.tradeNo).toBeUndefined();
    } finally {
        await expiredRun.context.close();
    }

    // 502 topup_status_invalid falls back to reconcile and settles cleanly.
    statusCalls = [];
    reconcileCalls = 0;
    statusResponseMode = "invalid-502";
    orderStatus = "success";
    orderSettled = true;
    checkoutQrExpiresAt = futureIso(15);
    const invalidRun = await openWeChatQRModal();
    try {
        await invalidRun.checkoutDialog.getByRole("button", { name: /^立\s*即\s*支\s*付$/ }).click();
        await invalidRun.checkoutDialog.waitFor({ state: "hidden", timeout: 10000 });
        await invalidRun.modal.getByText("¥ 128.50").waitFor();
        expect(statusCalls.length).toBe(1);
        expect(reconcileCalls).toBeGreaterThanOrEqual(1);
    } finally {
        await invalidRun.context.close();
    }
}, 40000);
