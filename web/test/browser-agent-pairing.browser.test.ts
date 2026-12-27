import { expect, test } from "bun:test";
import { chromium, type WebSocketRoute } from "playwright";
import { existsSync } from "node:fs";

async function openHarness() {
    const build = await Bun.build({ entrypoints: [import.meta.dir + "/fixtures/agent-pairing-harness.tsx"], target: "browser",
        define: { "process.env.NODE_ENV": '"production"', "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "production", VITE_QISITV_BROWSER_ONLY: "1", VITE_CANVAS_BACKEND_URL: "/api" }) },
        plugins: [{ name: "assets", setup(builder) {
            // Project navigation is not exercised by this connection-only UI
            // fixture; keep unrelated application routes out of its bundle.
            builder.onResolve({ filter: /^@\/router$/ }, () => ({ path: "router", namespace: "fixture" }));
            builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const router = { navigate() {} }", loader: "js" }));
            builder.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
            builder.onLoad({ filter: /\.(css|svg|png|jpe?g|gif|webp|woff2?)$/ }, () => ({ contents: "export default ''", loader: "js" }));
        } }],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const script = await build.outputs[0].text();
    const server = Bun.serve({ port: 0, fetch: (request) => new URL(request.url).pathname === "/harness.js"
        ? new Response(script, { headers: { "Content-Type": "text/javascript" } })
        : new Response('<meta charset="utf-8"><div id=root></div><script type="module" src="/harness.js"></script>', { headers: { "Content-Type": "text/html; charset=utf-8" } }) });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => path && existsSync(path));
    const browser = await chromium.launch({ executablePath, headless: true });
    return { server, browser };
}

test("指令有可见的复制结果，切换工具后只显示当前工具的提示，剪贴板受限时可全选", async () => {
    const { server, browser } = await openHarness();
    try {
        const page = await browser.newPage();
        page.setDefaultTimeout(8000);
        await page.addInitScript(() => {
            Object.defineProperty(navigator, "clipboard", { value: {
                write: async (items: ClipboardItem[]) => {
                    if (document.body.dataset.deny) throw new DOMException("denied", "NotAllowedError");
                    document.body.dataset.written = await (await items[0].getType("text/plain")).text();
                },
            } });
            document.execCommand = () => false;
        });
        await page.goto(`${server.url}#/agents`);
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const write = button("复制安装指令");
        await write.click();
        await page.getByRole("status").filter({ hasText: "安装指令已复制" }).waitFor();
        const last = () => page.locator("body").getAttribute("data-written");
        expect(await last()).toContain("qisitv@qisitv");
        await button("WorkBuddy").click();
        expect(await page.getByText(/安装指令已复制/).count()).toBe(0);
        await write.click();
        await page.getByText(/安装指令已复制/).waitFor();
        expect(await last()).toContain(".workbuddy/mcp.json");
        await page.reload();
        expect(await button("WorkBuddy").getAttribute("aria-pressed")).toBe("true");
        await page.evaluate(() => { document.body.dataset.deny = "1"; });
        for (const name of ["安装指令", "连接指令", "试用指令"]) {
            await button("复制" + name).click();
            const manual = page.getByRole("textbox", { name: name === "安装指令" ? "WorkBuddy 完整安装指令" : name });
            await manual.waitFor();
            expect(await page.getByText(/未能确认复制成功/).isVisible()).toBe(true);
            await manual.click();
            const text = await manual.inputValue();
            expect(text).toContain(name === "安装指令" ? ".workbuddy/mcp.json" : name === "连接指令" ? "qisitv_pair" : "文字节点");
            expect(await manual.evaluate((el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart)).toBe(text.length);
        }
    } finally { await browser.close(); server.stop(true); }
}, 60000);

test("连接链接需确认与目录授权；刷新或断线自动恢复，撤销后停止恢复", async () => {
    const { server, browser } = await openHarness();
    try {
        const page = await browser.newPage();
        const errors: string[] = [];
        const requests: string[] = [];
        const sockets: WebSocketRoute[] = [];
        let resumeStatus = 200;
        page.on("pageerror", (error) => errors.push(error.message));
        await page.route("http://127.0.0.1:17372/**", async (route) => {
            const request = route.request();
            const path = new URL(request.url()).pathname;
            requests.push(path);
            if (path === "/pair") expect(request.postDataJSON()).toEqual({ code: "TESTCODE" });
            await route.fulfill({ status: path === "/resume" ? resumeStatus : 200, contentType: "application/json", body: JSON.stringify({ token: "browser-test-token-abcdefghijklmnopqrstuvwxyz", expiresAt: new Date(Date.now() + 3600_000).toISOString(), resumable: true }) });
        });
        await page.routeWebSocket("ws://127.0.0.1:17372/ws", (route) => { sockets.push(route); });
        await page.goto(`${server.url}#/local?pair=TESTCODE&pair=BADVALUE&next=new`);
        await page.getByRole("alert").filter({ hasText: "连接链接无效" }).waitFor();
        expect(page.url()).not.toContain("pair=");
        await page.getByRole("button", { name: "手动输入配对码" }).click();
        const code = page.getByLabel("Agent 配对码");
        await code.fill("SHORT");
        await code.press("Enter");
        expect(await page.getByText(/请输入 Agent 返回的 8 位配对码/).isVisible()).toBe(true);
        expect(await page.getByRole("button", { name: "确认连接" }).isDisabled()).toBe(true);
        await page.goto(`${server.url}#/local?pair=TESTCODE&next=new`);
        await page.getByRole("button", { name: "忽略请求" }).click();
        expect(await page.getByRole("button", { name: "确认连接" }).count()).toBe(0);
        expect(requests).toEqual([]);
        await page.goto(`${server.url}#/local?pair=bad&next=new`);
        await page.getByRole("alert").filter({ hasText: "连接链接无效" }).waitFor({ state: "visible" });
        expect(page.url()).not.toContain("pair=");
        await page.goto(`${server.url}#/local?pair=TESTCODE&next=new`);
        await page.getByText("已收到 Agent 的连接请求", { exact: true }).waitFor();
        expect(page.url()).not.toContain("pair=");
        expect(page.url()).toContain("next=new");
        expect(await page.getByRole("button", { name: "确认连接", exact: true }).isDisabled()).toBe(true);
        expect(requests).toEqual([]);
        await page.getByRole("checkbox", { name: "测试目录已授权" }).check();
        await page.getByRole("button", { name: "确认连接", exact: true }).click();
        await page.getByRole("button", { name: "断开连接", exact: true }).waitFor();
        expect(requests).toEqual(["/pair"]);
        await page.reload();
        await page.getByRole("button", { name: "断开连接", exact: true }).waitFor();
        expect(requests).toEqual(["/pair", "/resume"]);
        await sockets.at(-1)!.close({ code: 1012, reason: "Test interruption" });
        await page.getByRole("status").filter({ hasText: "正在恢复" }).waitFor();
        await page.getByRole("button", { name: "断开连接", exact: true }).waitFor();
        expect(requests).toEqual(["/pair", "/resume", "/resume"]);
        await page.goto(`${server.url}#/agents?pair=OTHER123`);
        await page.getByText(/已忽略新的连接请求/).waitFor();
        expect(page.url()).not.toContain("OTHER123");
        expect(requests).toEqual(["/pair", "/resume", "/resume"]);
        // The tab forgets the session synchronously. Wait separately for the bridge
        // to acknowledge the POST before checking the request log or reloading.
        const [revoked] = await Promise.all([
            page.waitForResponse((response) => response.url() === "http://127.0.0.1:17372/unpair" && response.request().method() === "POST"),
            page.getByRole("button", { name: "断开连接", exact: true }).click(),
        ]);
        await page.getByRole("status").filter({ hasText: "已断开并取消" }).waitFor();
        expect(revoked.status()).toBe(200);
        expect(revoked.request().postDataJSON()).toEqual({ token: "browser-test-token-abcdefghijklmnopqrstuvwxyz" });
        expect(requests).toEqual(["/pair", "/resume", "/resume", "/unpair"]);
        await page.getByText(/已忽略新的连接请求/).waitFor({ state: "detached" });
        expect(await page.getByRole("button", { name: "确认连接", exact: true }).count()).toBe(0);
        await page.getByRole("button", { name: "手动输入配对码" }).click();
        expect(await code.inputValue()).toBe("");
        await page.reload();
        await page.getByRole("status").filter({ hasText: "尚未连接" }).waitFor();
        expect(requests).toEqual(["/pair", "/resume", "/resume", "/unpair"]);
        // A restarted bridge rejects the stored authorization; the UI must stop
        // retrying and require a fresh user-confirmed link, not auto-pair.
        await page.goto(`${server.url}#/local?pair=TESTCODE`);
        await page.getByRole("checkbox", { name: "测试目录已授权" }).check();
        await page.getByRole("button", { name: "确认连接", exact: true }).click();
        await page.getByRole("button", { name: "断开连接", exact: true }).waitFor();
        resumeStatus = 401;
        await page.reload();
        await page.getByRole("status").filter({ hasText: "已失效" }).waitFor();
        expect(requests.filter((path) => path === "/pair").length).toBe(2);
        expect(errors).toEqual([]);
    } finally { await browser.close(); server.stop(true); }
}, 60000);
