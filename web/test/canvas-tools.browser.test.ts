import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";

let server: ReturnType<typeof Bun.serve>;
let browser: Browser;
let page: Page;
let errors: string[];
let release: (() => void) | undefined;

beforeAll(async () => {
    const result = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/canvas-tools-harness.tsx"],
        target: "browser",
        define: { "process.env.NODE_ENV": '"production"' },
        plugins: [{
            name: "canvas-tool-fixture",
            setup(builder) {
                builder.onResolve({ filter: /^@\// }, args => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
                builder.onLoad({ filter: /services\/api\/resources\.ts$/ }, () => ({
                    loader: "ts", contents: "export const ownedResourceStorageKey = key => key; export const renderableMediaUrl = url => url;",
                }));
                builder.onLoad({ filter: /services\/image-storage\.ts$/ }, () => ({
                    loader: "ts",
                    contents: "export async function resolveImageUrl(key) { if (key === 'missing') throw Error('private details'); if(key === 'slow') await fetch('/slow'); return '/image/' + key; }",
                }));
            },
        }],
    });
    if (!result.success) throw new Error(result.logs.join("\n"));
    const script = await result.outputs.find(file => file.path.endsWith(".js"))!.text();
    server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            const path = new URL(request.url).pathname;
            if (path === "/app.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
            if (path === "/") return new Response('<!doctype html><html><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>', { headers: { "Content-Type": "text/html" } });
            if (path.startsWith("/image/")) {
                if (path === "/image/invalid") return new Response("corrupt", { headers: { "Content-Type": "image/png" } });
                const width = path.endsWith("large") ? 4096 : path.endsWith("wide") ? 1700 : 200;
                return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="200"></svg>', { headers: { "Content-Type": "image/svg+xml" } });
            }
            return new Response("", { status: 200 });
        },
    });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => !!p && existsSync(p));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60000);

beforeEach(async () => {
    errors = [];
    page = await browser.newPage();
    page.setDefaultTimeout(3600);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(server.url.toString());
    expect(errors).toEqual([]);
    await button("打开工具").waitFor();
});
afterEach(async () => {
    release?.();
    release = undefined;
    await page?.close();
    expect(errors).toEqual([]);
});
afterAll(async () => { await browser?.close(); server?.stop(true); });

const button = (name: string) => page.getByRole("button", { name, exact: true });
const dialog = () => page.getByRole("dialog");
const alert = () => page.getByRole("alert");
async function block(url: string) {
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/" + url, async route => { await pending; await route.fulfill({ status: 200 }); });
}

test("on demand only, cancelling a slow tool keeps the draft, ignores late completion and reuses the loaded tool", async () => {
    await block("module");
    expect(await page.locator("body").getAttribute("data-calls")).toBeNull();
    await page.getByLabel("原稿").fill("草稿");
    await button("打开工具").click();
    await button("取消等待").waitFor();
    expect(await dialog().innerText()).toContain("正在打开审片");
    await button("取消等待").click();
    await dialog().waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.textContent === "打开工具");
    const done = page.waitForResponse("**/module");
    release!();
    await done;
    await page.getByLabel("原稿").fill("新草稿");
    expect(await button("已打开 草稿").count()).toBe(0);
    await button("打开工具").click();
    await button("已打开 新草稿").click();
    expect(await page.locator("body").getAttribute("data-calls")).toBe("1");
});

test("load failure does not propagate, expose raw details or re-open automatically", async () => {
    await page.route("**/module", route => route.fulfill({ status: 503 }), { times: 1 });
    await button("打开工具").click();
    expect(await alert().innerText()).toContain("审片加载失败");
    expect(await page.locator("body").innerText()).not.toContain("private details");
    expect(await page.locator("body").getAttribute("data-calls")).toBe("1");
    await page.keyboard.press("Escape");
    await dialog().waitFor({ state: "detached" });
    await button("打开工具").click();
    await button("已打开 保留文本").click();
    expect(await page.locator("body").getAttribute("data-calls")).toBe("2");
    await button("打开预览").click();
    expect(await alert().innerText()).toContain("预览加载失败");
    await dialog().getByRole("button", { name: "关闭", exact: true }).last().click();
    await dialog().waitFor({ state: "detached" });
});

test("explicit retry stays in the original view and only loads the requested module", async () => {
    await page.route("**/module", route => route.fulfill({ status: 503 }), { times: 1 });
    await button("打开工具").click();
    const retry = button("重新加载");
    await retry.waitFor();
    await block("module");
    await retry.click();
    await button("取消等待").waitFor();
    await page.waitForFunction(() => document.body.dataset.calls === "2");
    expect(await alert().count()).toBe(0);
    release!();
    await button("已打开 保留文本").click();
    expect(await page.locator("body").getAttribute("data-calls")).toBe("2");
    expect(await page.locator("[data-result]").innerText()).toBe("");
});

test("bad bytes never become a synthetic 1024 px image or enable upscale", async () => {
    await button("invalid").click();
    await button("生成放大图").waitFor();
    await page.waitForFunction(() => /源图\s*\d+ x \d+ px/.test(document.body.innerText) || document.querySelector('[role="alert"]'));
    expect(await dialog().innerText()).not.toContain("1024 x 1024");
    expect(await button("生成放大图").isDisabled()).toBe(true);
    expect(await alert().innerText()).toContain("原图");
});

test("missing or unreadable source can be dismissed, leaves no confirm or side effects", async () => {
    await button("missing").click();
    expect(await alert().innerText()).toContain("原图");
    expect(await dialog().innerText()).not.toContain("private details");
    await page.keyboard.press("Escape");
    await dialog().waitFor({ state: "detached" });
    expect(await page.locator("[data-result]").innerText()).toBe("");
});

test("changing source while reading cannot display the previous image or submit its dimensions", async () => {
    await block("slow");
    const requested = page.waitForRequest("**/slow");
    await button("slow").click();
    await requested;
    await button("取消等待").waitFor();
    await page.getByText("wide", { exact: true }).evaluate(node => (node as HTMLElement).click());
    await page.getByText("1700 x 200 px", { exact: true }).waitFor();
    const done = page.waitForResponse("**/slow");
    release!();
    await done;
    await button("生成放大图").click();
    expect(await page.locator("[data-result]").innerText()).toBe("wide/2048");
    await page.getByText("large", { exact: true }).evaluate(node => (node as HTMLElement).click());
    await page.getByText("源图", { exact: true }).locator("..").getByText("4096 x 200 px", { exact: true }).waitFor();
    expect(await page.getByText("4096 x 200 px", { exact: true }).count()).toBe(2);
    expect(await button("生成放大图").isDisabled()).toBe(true);
    await page.getByText("square", { exact: true }).evaluate(node => (node as HTMLElement).click());
    await page.getByText("200 x 200 px", { exact: true }).waitFor();
    await button("生成放大图").click();
    expect(await page.locator("[data-result]").innerText()).toBe("square/1024");
});
