import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright";
import { compileAppStyles } from "./helpers/app-styles";

test("model service dialog, channel and batch reads can be stopped independently even when the catalog replies late", async () => {
    const build = await Bun.build({ entrypoints: [import.meta.dir + "/fixtures/qisi-catalog-harness.tsx"], target: "browser", define: {
        "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "production", VITE_CANVAS_LOCAL_MODE: "true", VITE_CANVAS_BACKEND_URL: "/api", VITE_QISITV_BROWSER_ONLY: "1" }),
        "process.env.NODE_ENV": '"production"',
    }, plugins: [{ name: "source", setup(builder) {
        builder.onResolve({ filter: /^@\/components\/model-logo$/ }, () => ({ path: "model-logo", namespace: "test-icons" }));
        builder.onLoad({ filter: /.*/, namespace: "test-icons" }, () => ({ contents: "export function ModelLogo() { return null; }", loader: "js" }));
        builder.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
    } }] });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = await compileAppStyles([await build.outputs.find((output) => output.path.endsWith(".css"))!.text()]);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/run.js") return new Response(js, { headers: { "content-type": "text/javascript" } });
        if (path === "/style.css") return new Response(css, { headers: { "content-type": "text/css" } });
        if (path !== "/") return new Response(null, { status: 404 });
        return new Response(`<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css">
            <body class="app-user-overlays app-product-overlays"><div id="root" class="app-product-workspace"></div>
            <script type="module" src="/run.js"></script></body></html>`, { headers: { "content-type": "text/html" } });
    } });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => Boolean(p && existsSync(p)));
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
        page.setDefaultTimeout(8000);
        const unexpected: string[] = [];
        page.on("pageerror", (error) => unexpected.push(error.message));
        await page.route("**/*", (route) => {
            const u = new URL(route.request().url());
            if (u.origin === server.url.origin && route.request().method() === "GET") return route.continue();
            unexpected.push(u.pathname);
            return route.abort();
        });
        await page.clock.install();
        await page.goto(server.url.href);
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const stop = button("停止读取");
        const reads = () => page.evaluate(() => window.fixtureCatalog.list());
        const pending = page.getByRole("region", { name: "正在读取 qisi API 模型目录" });
        const rows = page.locator(".settings-channel");
        const first = rows.nth(0);
        const refresh = first.getByRole("button", { name: "拉取模型", exact: true });
        await refresh.click();
        await stop.waitFor();
        const initialStop = await stop.boundingBox();
        await page.clock.fastForward(12_000);
        await pending.getByText(/最多等待 150 秒/).waitFor();
        expect((await stop.boundingBox())?.x).toBe(initialStop?.x);
        expect(await pending.getByRole("timer").innerText()).toMatch(/^1[2-9] 秒$/);
        await stop.click();
        await refresh.click();
        await stop.waitFor();
        await page.evaluate(() => window.fixtureCatalog.reply(0));
        await page.evaluate(() => new Promise(requestAnimationFrame));
        expect(await reads()).toEqual([true, false]);
        expect(await stop.count()).toBe(1);
        await stop.click();
        await page.evaluate(() => window.fixtureCatalog.reply(1));
        await button("拉取全部渠道模型").click();
        await rows.nth(1).getByRole("button", { name: "停止读取" }).waitFor();
        await first.getByRole("button", { name: "停止读取" }).click();
        expect(await reads()).toEqual([true, true, true, false]);
        await page.evaluate(() => { window.fixtureCatalog.reply(2); window.fixtureCatalog.reply(3); });
        await page.waitForFunction(() => window.fixtureCatalog.models()[1]?.includes("doubao_seedream_4_5"));
        expect(await page.evaluate(() => window.fixtureCatalog.models()[0])).toEqual(["doubao_seedance_2_5"]);
        await button("添加模型服务").first().click();
        const key = page.locator('.model-service-connection input[type="password"]').first();
        await key.fill("fixture-draft");
        const read = button("读取模型");
        await read.click();
        await stop.waitFor();
        await page.clock.fastForward(12_000);
        for (const width of [1280, 768, 375, 320]) {
            await page.setViewportSize({ width, height: 740 });
            const bounds = await stop.boundingBox();
            expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height < 740).toBe(true);
            expect(await pending.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        }
        await stop.click();
        expect(await key.inputValue()).toBe("fixture-draft");
        await read.click();
        await stop.waitFor();
        await page.evaluate(() => { window.fixtureCatalog.reply(4); window.fixtureCatalog.reply(5, 429); });
        await page.getByText(/限流.*42 秒/).waitFor();
        await page.clock.fastForward(60_000);
        expect(await reads()).toEqual([true, true, true, false, true, false]);
        expect(await page.locator("body").innerText()).not.toContain("private-data");
        await read.click();
        await stop.waitFor();
        await page.keyboard.press("Escape");
        await stop.waitFor({ state: "hidden" });
        expect((await reads()).at(-1)).toBe(true);
        await page.evaluate(() => window.fixtureCatalog.reply(6));
        await refresh.click();
        await stop.waitFor();
        await page.evaluate(() => window.fixtureCatalog.reply(7, 429));
        const rateNotice = first.getByText(/限流.*42 秒/);
        await rateNotice.waitFor();
        await page.clock.fastForward(10_000);
        expect(await rateNotice.isVisible()).toBe(true);
        await refresh.click();
        await stop.waitFor();
        expect(await rateNotice.count()).toBe(0);
        await stop.click();
        await page.evaluate(() => window.fixtureCatalog.reply(8));
        expect(await page.evaluate(() => window.fixtureCatalog.models()[0])).toEqual(["doubao_seedance_2_5"]);
        expect(unexpected).toEqual([]);
    } finally {
        await browser.close();
        server.stop(true);
    }
}, 90_000);
