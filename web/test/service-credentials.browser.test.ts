import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import { compileAppStyles } from "./helpers/app-styles";

// 截图目录与 BeefTV PR 流程一致：/tmp/beeftv-pr-shots/<需求号>/
const shotDirectory = process.env.BEEFTV_SHOT_DIR || "/tmp/beeftv-pr-shots/27";
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
    const build = await Bun.build({ entrypoints: [import.meta.dir + "/fixtures/model-service-credentials-harness.tsx"], target: "browser", define: {
        "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env.MODE": '"production"', "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"', "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"', "process.env.NODE_ENV": '"production"',
    }, plugins: [{ name: "source", setup(builder) {
        builder.onResolve({ filter: /^@\/components\/model-logo$/ }, () => ({ path: "model-logo", namespace: "test-icons" }));
        builder.onLoad({ filter: /.*/, namespace: "test-icons" }, () => ({ contents: "export function ModelLogo() { return null; }", loader: "js" }));
        builder.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
    } }] });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = await compileAppStyles([await build.outputs.find((output) => output.path.endsWith(".css"))!.text()]);
    const providers = [
        // 真实目录里文本要用的 chat-completion 也在，否则旧连接补出来的文本协议找不到定义。
        { id: "chat-completion", name: "OpenAI Chat Completions", create: "POST /chat/completions", contentType: "application/json", authType: "bearer" },
        { id: "volcengine-ark-video", name: "Volcengine Ark Seedance", create: "POST /api/v3/contents/generations/tasks", poll: "GET /api/v3/contents/generations/tasks/{task_id}", contentType: "application/json", authType: "bearer" },
        { id: "volcengine-ark-agent-plan-video", name: "Volcengine Ark Agent Plan Seedance", create: "POST /api/plan/v3/contents/generations/tasks", poll: "GET /api/plan/v3/contents/generations/tasks/{task_id}", contentType: "application/json", authType: "bearer" },
        { id: "volcengine-jimeng-video", name: "Volcengine Jimeng Video", create: "POST /?Action=CVSync2AsyncSubmitTask", poll: "GET /?Action=CVSync2AsyncGetResult", contentType: "application/json", authType: "volcengine-v4" },
    ].map((provider) => ({ ...provider, version: "1.0.0", vendor: "BeefTV", categories: [provider.id === "chat-completion" ? "text" : "video"], scopes: ["user.custom-channel"], enabled: true }));
    server = Bun.serve({ port: 0, fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/harness.js") return new Response(js, { headers: { "Content-Type": "application/javascript" } });
        if (url.pathname === "/harness.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
        if (url.pathname === "/api/plugins/catalog") return Response.json({ code: 0, data: { providers }, msg: "ok" });
        // 方舟没有 OpenAI 格式的模型目录：这里复现真实返回，让界面走「读不到」的分支。
        if (url.pathname === "/api/ai/models") return Response.json({ code: 502, data: null, msg: "模型服务未提供此模型目录接口，请核对地址或手动添加模型", reason: "catalog_unsupported" }, { status: 502 });
        if (url.pathname.startsWith("/api/")) return Response.json({ code: 0, data: {}, msg: "ok" });
        const dark = url.searchParams.get("theme") === "dark";
        return new Response(`<html class="${dark ? "dark" : ""}"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/harness.css"><body class="app-user-overlays app-product-overlays"><div id="root" class="app-product-workspace"></div><script type="module" src="/harness.js"></script></body></html>`, { headers: { "Content-Type": "text/html" } });
    } });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path): path is string => Boolean(path && existsSync(path)));
    browser = await chromium.launch({ executablePath, headless: true });
    mkdirSync(shotDirectory, { recursive: true });
}, 180000);
afterAll(async () => { server?.stop(true); await browser?.close(); }, 60000);

const savedOf = (page: Page) => page.evaluate(() => (globalThis as unknown as { __saved: Array<{ name: string; baseUrl: string; apiKey: string; secretKey?: string; models: string[]; profiles: Array<{ model: string; capability: string }> }> }).__saved);

/** bun 的 expect 没有 poll：自己等保存结果落下来，避免用固定 sleep 猜。 */
async function waitForSaved(page: Page, count: number, label: string) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        if ((await savedOf(page)).length >= count) return;
        await page.waitForTimeout(100);
    }
    throw new Error(`${label}：等了 5 秒仍未保存`);
}

async function openConnectionStep(scenario: string) {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, deviceScaleFactor: 2 });
    await page.goto(server.url.toString() + `?scenario=${scenario}`);
    // initial 通道从第 2 步进来，回到「连接信息」看凭证字段。
    await page.getByRole("button", { name: "连接信息", exact: true }).click();
    await page.getByText("连接名称", { exact: true }).waitFor();
    return page;
}

async function openModelsStep(scenario: string) {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, deviceScaleFactor: 2 });
    await page.goto(server.url.toString() + `?scenario=${scenario}`);
    await page.getByText("选择你要使用的模型", { exact: true }).waitFor();
    return page;
}

/** 「保存并使用」在第二步，「连接信息」在第一步：跳过目录读取进第二步才点得到保存。 */
async function openSaveStep(scenario: string) {
    const page = await openConnectionStep(scenario);
    await page.getByRole("button", { name: "手动添加模型", exact: true }).click();
    await page.getByRole("button", { name: "保存并使用", exact: true }).waitFor();
    return page;
}

async function shot(page: Page, name: string) {
    await page.screenshot({ path: `${shotDirectory}/${name}.png` });
}

test("changing a search endpoint or provider clears draft credentials for both test and save", async () => {
    const page = await browser.newPage();
    try {
        const config = { mode: "custom", provider: "deepseek", baseUrl: "", hasApiKey: true, effectiveSource: "custom" };
        const path = "/api/workspace/web-search-config";
        await page.route("**" + path, (route) => route.fulfill({ json: { code: 0, data: config } }));
        await page.route("**" + path + "/test", (route) => route.fulfill({ json: { code: 0, data: { ok: true, provider: "deepseek", resultCount: 0, latencyMs: 2 } } }));
        await page.goto(server.url.toString() + "?scenario=search");
        const address = page.getByLabel("接口地址（URL）");
        const key = page.getByLabel("API Key", { exact: true });
        const clear = page.getByRole("button", { name: "清除密钥" });
        await clear.waitFor();
        await address.fill("https://api.deepseek.com/v2/");
        expect(await key.getAttribute("placeholder")).toContain("已加密保存");
        await key.fill("draft-for-the-previous-address");
        await address.fill("https://alternative.example/v2");
        expect(await key.inputValue()).toBe("");
        expect(await key.getAttribute("placeholder")).not.toContain("已加密保存");
        expect(await clear.count()).toBe(0);
        const testRequest = page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname === path + "/test");
        await page.getByRole("button", { name: "测试搜索" }).click();
        expect((await testRequest).postDataJSON()).toEqual({ mode: "custom", provider: "deepseek", baseUrl: "https://alternative.example/v2" });
        await key.fill("draft-for-the-previous-provider");
        await page.getByRole("combobox").click();
        await page.locator(".ant-select-item-option").filter({ hasText: "Tavily" }).click();
        expect(await key.inputValue()).toBe("");
        expect(await address.inputValue()).toBe("");
        expect(await clear.count()).toBe(0);
        const saveRequest = page.waitForRequest((req) => req.method() === "PUT" && new URL(req.url()).pathname === path);
        await page.getByRole("button", { name: "保存搜索配置" }).click();
        expect((await saveRequest).postDataJSON()).toEqual({ mode: "custom", provider: "tavily", baseUrl: "" });
    } finally { await page.close(); }
}, 30000);

test("vendor shortcuts are discoverable and async address details do not shift the connection dialog", async () => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, reducedMotion: "reduce" });
    try {
        const { contributes } = await Bun.file(import.meta.dir + "/../../plugin-packages/openai-chat-completions/manifest.json").json();
        const protocol = contributes.providers[0];
        await page.route("**/api/plugins/catalog?*", (route) => route.fulfill({ json: { code: 0, data: {
            providers: [{ ...protocol, categories: ["text"], enabled: true }],
        } } }));
        await page.route("**/api/ai/request-urls", (route) => {
            const { baseUrl } = route.request().postDataJSON();
            return route.fulfill({ json: { code: 0, data: { catalog: baseUrl + "/models", text: {} } } });
        });
        await page.clock.setFixedTime(new Date("2026-11-20T00:00:00+08:00"));
        await page.goto(server.url.toString() + "?scenario=new-service");
        const sidebar = page.getByRole("complementary", { name: "选择服务商" });
        const shortcuts = sidebar.getByRole("group", { name: "其他服务商" });
        const more = shortcuts.getByRole("button", { name: "更多服务商" });
        await more.waitFor();
        expect(await more.getAttribute("aria-expanded")).toBe("false");
        for (const viewport of [{ width: 1000, height: 560 }, { width: 390, height: 650 }, { width: 1120, height: 900 }]) {
            await page.setViewportSize(viewport);
            const primary = sidebar.locator(".model-service-provider");
            expect(await primary.count()).toBe(7);
            const clippedRows = await primary.evaluateAll((rows) => {
                const body = rows[0].closest(".model-service-body")!.getBoundingClientRect();
                return rows.filter((row) => {
                    const { top, bottom } = row.getBoundingClientRect();
                    return (row as HTMLElement).offsetHeight < 44 || top < body.top || bottom > body.bottom + 1;
                }).map((row) => row.textContent);
            });
            expect(clippedRows).toEqual([]);
        }
        const deepSeek = shortcuts.getByRole("button", { name: "DeepSeek", exact: true });
        expect(await deepSeek.count()).toBe(0);
        await more.click();
        // React may commit the expanded list on the next frame, especially after a resize.
        await deepSeek.waitFor({ state: "visible" });
        expect(await shortcuts.locator(".model-service-vendor").count()).toBe(protocol.presets.length);
        await deepSeek.click();
        expect(await page.getByRole("textbox", { name: "服务地址" }).inputValue()).toBe("https://api.deepseek.com");
        await more.click();
        await deepSeek.waitFor({ state: "detached" });
        expect(await deepSeek.count()).toBe(0);
        // The opening animation scales the whole dialog. Measure the layout only once it is at full size.
        const frameSelector = ".model-service-modal .ant-modal-container";
        const frame = page.locator(frameSelector);
        await page.waitForFunction((selector) => {
            const el = document.querySelector<HTMLElement>(selector);
            if (!el?.offsetWidth || !el.offsetHeight) return false;
            const box = el.getBoundingClientRect();
            return Math.abs(box.width - el.offsetWidth) < 0.5 && Math.abs(box.height - el.offsetHeight) < 0.5;
        }, frameSelector, { timeout: 5000 });
        const before = await frame.boundingBox();
        expect(before).not.toBeNull();
        for (const name of ["Google Gemini", "火山方舟"]) {
            await sidebar.getByRole("button", { name, exact: true }).click();
            const base = await page.getByRole("textbox", { name: "服务地址" }).inputValue();
            await page.locator(".model-service-url code").filter({ hasText: base + "/models" }).waitFor();
            expect(await frame.boundingBox()).toEqual(before);
            expect(await sidebar.getByRole("button", { name, exact: true }).getAttribute("aria-pressed")).toBe("true");
        }
    } finally { await page.close(); }
}, 60000);

test("scrolling expanded vendor list keeps connection form visible and panes scroll independently on desktop", async () => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, reducedMotion: "reduce" });
    try {
        const { contributes } = await Bun.file(import.meta.dir + "/../../plugin-packages/openai-chat-completions/manifest.json").json();
        const protocol = contributes.providers[0];
        await page.route("**/api/plugins/catalog?*", (route) => route.fulfill({ json: { code: 0, data: {
            providers: [{ ...protocol, categories: ["text"], enabled: true }],
        } } }));
        await page.route("**/api/ai/request-urls", (route) => {
            const { baseUrl } = route.request().postDataJSON();
            return route.fulfill({ json: { code: 0, data: { catalog: baseUrl + "/models", text: {} } } });
        });
        await page.goto(server.url.toString() + "?scenario=new-service&theme=dark");
        const sidebar = page.getByRole("complementary", { name: "选择服务商" });
        await sidebar.getByRole("button", { name: "更多服务商" }).click();
        const vendors = sidebar.locator(".model-service-vendor");
        const lastVendor = vendors.last();
        await lastVendor.scrollIntoViewIfNeeded();
        await lastVendor.click();

        const afterSidebarScroll = await page.evaluate(() => {
            const body = document.querySelector(".model-service-body")!;
            const providersEl = document.querySelector(".model-service-providers")!;
            const fieldsEl = document.querySelector(".model-service-fields")!;
            const bodyRect = body.getBoundingClientRect();
            const inputs = ["连接名称", "API Key", "服务地址"].map((label) => {
                const rect = document.querySelector(`input[aria-label="${label}"]`)!.getBoundingClientRect();
                return rect.top >= bodyRect.top && rect.bottom <= bodyRect.bottom;
            });
            return {
                bodyScrollTop: body.scrollTop,
                bodyOverflow: body.scrollHeight - body.clientHeight,
                providersScrollTop: providersEl.scrollTop,
                providersOverflow: providersEl.scrollHeight - providersEl.clientHeight,
                fieldsScrollTop: fieldsEl.scrollTop,
                allInputsVisible: inputs.every(Boolean),
            };
        });
        expect(afterSidebarScroll.bodyScrollTop).toBe(0);
        expect(afterSidebarScroll.bodyOverflow).toBeLessThanOrEqual(1);
        expect(afterSidebarScroll.providersOverflow).toBeGreaterThan(100);
        expect(afterSidebarScroll.providersScrollTop).toBeGreaterThan(100);
        expect(afterSidebarScroll.fieldsScrollTop).toBe(0);
        expect(afterSidebarScroll.allInputsVisible).toBe(true);

        // 右侧展开高级设置后应独立滚动，且切换服务商时右侧回顶、左侧保持原位置。
        await page.getByRole("button", { name: "高级设置" }).click();
        const sidebarBeforeFieldsScroll = afterSidebarScroll.providersScrollTop;
        const afterFieldsScroll = await page.evaluate(() => {
            const fieldsEl = document.querySelector(".model-service-fields")!;
            const providersEl = document.querySelector(".model-service-providers")!;
            fieldsEl.scrollTop = fieldsEl.scrollHeight;
            return { fieldsScrollTop: fieldsEl.scrollTop, providersScrollTop: providersEl.scrollTop };
        });
        expect(afterFieldsScroll.fieldsScrollTop).toBeGreaterThan(100);
        expect(afterFieldsScroll.providersScrollTop).toBe(sidebarBeforeFieldsScroll);

        await vendors.nth((await vendors.count()) - 2).click();
        const scrollAfterSwitch = await page.evaluate(() => ({
            fieldsScrollTop: document.querySelector(".model-service-fields")!.scrollTop,
            providersScrollTop: document.querySelector(".model-service-providers")!.scrollTop,
        }));
        expect(scrollAfterSwitch.fieldsScrollTop).toBe(0);
        expect(scrollAfterSwitch.providersScrollTop).toBe(sidebarBeforeFieldsScroll);

        // 窄屏单栏下恢复由外层 .model-service-body 统一纵向滚动。
        await page.setViewportSize({ width: 390, height: 650 });
        const mobileScroll = await page.evaluate(() => {
            const body = document.querySelector(".model-service-body")!;
            const providersEl = document.querySelector(".model-service-providers")!;
            const fieldsEl = document.querySelector(".model-service-fields")!;
            return {
                bodyOverflowY: getComputedStyle(body).overflowY,
                providersOverflowY: getComputedStyle(providersEl).overflowY,
                fieldsOverflowY: getComputedStyle(fieldsEl).overflowY,
                bodyCanScroll: body.scrollHeight > body.clientHeight,
            };
        });
        expect(mobileScroll).toEqual({
            bodyOverflowY: "auto",
            providersOverflowY: "visible",
            fieldsOverflowY: "visible",
            bodyCanScroll: true,
        });
    } finally { await page.close(); }
}, 60000);

test("an Ark connection without a protocol names both key kinds instead of one generic API Key", async () => {
    const page = await openConnectionStep("ark-none");
    try {
        expect(await page.locator('input[aria-label="API Key"]').count()).toBe(1);
        // 两类 Key 的对比和即梦的凭证都在同一个字段说明里，全部可见后再截图。
        await page.getByText("方舟有两类 Key，不能混用").waitFor();
        await page.getByText("Agent Plan 专属 Key 配 /api/plan/v3").waitFor();
        await page.getByText("选好模型和协议后，这里会写明填哪一种。").waitFor();
        await page.waitForTimeout(400);
        await shot(page, "01-ark-two-key-kinds");
    } finally { await page.close(); }
}, 60000);

test("a manually added model keeps the type the user picked, and adding without one is refused", async () => {
    const page = await openConnectionStep("ark-none");
    try {
        await page.locator('input[aria-label="API Key"]').fill("synthetic-key");
        await page.getByRole("button", { name: "读取模型", exact: true }).click();
        await page.getByText("火山方舟不提供 OpenAI 格式的模型目录").waitFor();
        // 真实的上游错误原因要留着，不能被替代掉。
        await page.getByText("模型服务未提供此模型目录接口").waitFor();
        await shot(page, "02-ark-catalog-unavailable");
        await page.getByRole("button", { name: "手动添加模型", exact: true }).click();
        await page.getByText("选择你要使用的模型", { exact: true }).waitFor();
        // 类型不再替用户默认成「文本」：目录读不到时，seedance 这类视频模型曾被存成文本。
        expect((await page.locator(".model-service-manual .ant-select").textContent())?.trim()).toBe("选择类型");
        await page.locator('input[aria-label="模型 ID"]').fill("doubao-seedance-2.5");
        // antd 会在两个汉字的按钮文案里插入空格，按文案匹配取不到，直接点这一行的按钮。
        await page.locator(".model-service-manual button").click();
        await page.getByText("请先选择模型类型，再点「添加」").waitFor();
        expect(await page.locator(".model-service-model").count()).toBe(0);
        expect(await page.getByText("已选 0 个").count()).toBe(1);
        await shot(page, "03-manual-type-required");
        // 筛选区也有「视频」两个字，只有下拉弹层里的选项才算选类型。
        await page.locator(".model-service-manual .ant-select").click();
        await page.locator(".ant-select-dropdown .ant-select-item-option").filter({ hasText: "视频" }).click();
        await page.locator(".model-service-manual button").click();
        // 选完类型下拉仍在展开：截图前先收起来，避免挡住底部按钮。
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
        // 断言必须落在这一行模型上：页面里常驻的「视频」筛选项会让全局查找假通过。
        const row = page.locator(".model-service-model").filter({ hasText: "doubao-seedance-2.5" });
        await row.waitFor();
        expect(await row.locator(".model-service-kind").textContent()).toBe("视频");
        expect(await page.getByText("已选 1 个").count()).toBe(1);
        // 加完一个模型，类型回到未选：下一个模型要重新选，不会被上一次的视频带走。
        expect((await page.locator(".model-service-manual .ant-select").textContent())?.trim()).toBe("选择类型");
        await shot(page, "03b-manual-model-added");
        // 界面文字正确不等于存对了：再看真正提交给保存的能力。
        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        await waitForSaved(page, 1, "手动添加视频模型");
        expect((await savedOf(page))[0].profiles).toEqual([{ model: "doubao-seedance-2.5", capability: "video" }]);
    } finally { await page.close(); }
}, 60000);

test("an Agent Plan model asks for the Agent Plan key, and mixing both key kinds blocks saving", async () => {
    const page = await openConnectionStep("agent-plan");
    try {
        expect(await page.locator('input[aria-label="Agent Plan 专属 Key"]').count()).toBe(1);
        await page.getByText("只填 Agent Plan 专属 Key。填成普通方舟 Key 会调用失败，还可能多扣费。").waitFor();
        await shot(page, "04-agent-plan-key");
    } finally { await page.close(); }

    const native = await openConnectionStep("ark-native");
    try {
        expect(await native.locator('input[aria-label="方舟 API Key"]').count()).toBe(1);
        await native.getByText("Agent Plan 专属 Key 不要填在这里").waitFor();
        await shot(native, "08-ark-native-key");
    } finally { await native.close(); }

    const mixed = await openSaveStep("ark-mixed");
    try {
        // 不用点任何按钮，选完模型就能看到要拆连接。
        await mixed.getByText("请拆成两个连接").first().waitFor();
        await mixed.locator(".model-service-feedback").waitFor();
        await shot(mixed, "05-ark-mixed-keys");
        // 真点保存也不能落地：混用凭证会被拦在提交前。
        await mixed.getByRole("button", { name: "保存并使用", exact: true }).click();
        await mixed.getByText("请拆成两个连接").first().waitFor();
        expect((await savedOf(mixed)).length).toBe(0);
    } finally { await mixed.close(); }
}, 60000);

test("a Jimeng connection needs the paired Secret Key, and saves both keys once it has them", async () => {
    const page = await openSaveStep("jimeng");
    try {
        await page.getByRole("button", { name: "连接信息", exact: true }).click();
        expect(await page.locator('input[aria-label="Access Key（AK）"]').count()).toBe(1);
        // 需要两个密钥时高级设置自动展开，Secret Key 就在眼前。
        await page.getByText("Secret Key（SK） · 必填", { exact: true }).waitFor();
        await page.getByText("即梦用火山引擎的 AK/SK 签名").waitFor();
        await page.locator('input[aria-label="Access Key（AK）"]').fill("synthetic-ak");
        await page.getByRole("button", { name: "手动添加模型", exact: true }).click();
        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        await page.getByText("请填写 Secret Key（SK）：这个接口要两个密钥，缺一个会签名失败", { exact: true }).waitFor();
        expect((await savedOf(page)).length).toBe(0);
        // 截图要同时看到「必填的 Secret Key」和底下那条缺 SK 的提示。
        await page.locator('input[aria-label="Secret Key（SK）"]').scrollIntoViewIfNeeded();
        await shot(page, "06-jimeng-ak-sk-required");
        // 补齐 SK 之后能正常保存，且两个密钥都进了保存内容。
        // 拦截保存会退回第 1 步，所以这里不需要再点「连接信息」。
        await page.locator('input[aria-label="Secret Key（SK）"]').fill("synthetic-sk");
        await page.getByRole("button", { name: "手动添加模型", exact: true }).click();
        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        await waitForSaved(page, 1, "补齐 AK/SK");
        expect((await savedOf(page))[0]).toMatchObject({ apiKey: "synthetic-ak", secretKey: "synthetic-sk" });
    } finally { await page.close(); }
}, 60000);

test("an already saved Jimeng connection is not blocked when the workspace hides its keys", async () => {
    const page = await openSaveStep("jimeng-saved");
    try {
        await page.getByRole("button", { name: "连接信息", exact: true }).click();
        // 外部工作区回读的样子：AK 和 SK 字段都是空串，后端用 hasSecretKey 说明 SK 已经存过。
        // 这种连接重填 AK 时不能要求重填 SK，保存时后端沿用原来那份。
        expect(await page.locator('input[aria-label="Access Key（AK）"]').inputValue()).toBe("");
        expect(await page.locator('input[aria-label="Secret Key（SK）"]').inputValue()).toBe("");
        // 重新填 AK 是本来就要做的事（旧值被隐去）；填完不能再被要求重填后端已保存的 SK。
        await page.locator('input[aria-label="Access Key（AK）"]').fill("refilled-ak");
        await page.getByRole("button", { name: "手动添加模型", exact: true }).click();
        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        await waitForSaved(page, 1, "已保存凭证的连接");
        expect((await savedOf(page))[0]).toMatchObject({ apiKey: "refilled-ak", secretKey: "" });
    } finally { await page.close(); }
}, 60000);

test("a legacy text model without a profile cannot hide the second key kind at save time", async () => {
    const page = await openConnectionStep("ark-legacy-text");
    try {
        // 文本模型还没写过 profile，草稿上只看得到 Agent Plan 这一种 Key。
        expect(await page.locator('input[aria-label="Agent Plan 专属 Key"]').count()).toBe(1);
        await page.locator('input[aria-label="Agent Plan 专属 Key"]').fill("synthetic-plan-key");
        await page.getByRole("button", { name: "手动添加模型", exact: true }).click();
        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        // 保存时会按最终提交的 profiles 复查：文本模型补成普通方舟协议，和 Agent Plan 就是混用。
        await page.getByText("请拆成两个连接").first().waitFor();
        await page.waitForTimeout(300);
        expect((await savedOf(page)).length).toBe(0);
    } finally { await page.close(); }
}, 60000);

test("switching a saved API-key connection to Jimeng still asks for the Secret Key", async () => {
    const page = await openSaveStep("jimeng-switched");
    try {
        await page.getByRole("button", { name: "连接信息", exact: true }).click();
        // 这条连接后端只存过 API Key，没有 SK 可沿用：只填 AK 不能放行。
        expect(await page.locator('input[aria-label="Secret Key（SK）"]').inputValue()).toBe("");
        await page.locator('input[aria-label="Access Key（AK）"]').fill("refilled-ak");
        await page.getByRole("button", { name: "手动添加模型", exact: true }).click();
        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        await page.getByText("请填写 Secret Key（SK）：这个接口要两个密钥，缺一个会签名失败", { exact: true }).waitFor();
        expect((await savedOf(page)).length).toBe(0);
        // 补上 SK 之后才能保存，两个密钥一起提交。
        await page.locator('input[aria-label="Secret Key（SK）"]').fill("synthetic-sk");
        await page.getByRole("button", { name: "手动添加模型", exact: true }).click();
        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        await waitForSaved(page, 1, "改协议后补 SK");
        expect((await savedOf(page))[0]).toMatchObject({ apiKey: "refilled-ak", secretKey: "synthetic-sk" });
    } finally { await page.close(); }
}, 60000);

test("the model-level protocol panel says where each of the two keys goes", async () => {
    const page = await openModelsStep("jimeng");
    try {
        await page.getByRole("button", { name: "高级模型设置与测试", exact: true }).click();
        await page.getByRole("button", { name: "配置使用", exact: true }).click();
        // 选中签名协议时，模型面板直接说明两个密钥分别填在哪。
        const hint = page.getByText(/两个密钥签名：「连接信息」的密钥栏填Access Key（AK）/);
        await hint.waitFor();
        // 等弹层动画结束，再把提示滚进可视区，否则截图是半透明的滚动中途。
        await page.waitForTimeout(600);
        await hint.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        const box = await page.locator(".ant-modal").last().boundingBox();
        if (!box) throw new Error("没有找到模型配置弹层");
        await page.screenshot({ path: `${shotDirectory}/07-model-protocol-credential-hint.png`, clip: { x: box.x, y: box.y, width: box.width, height: Math.min(box.height, 900) } });
    } finally { await page.close(); }
}, 60000);

test("reduced motion keeps manual and row type pickers selectable, and choosing one video protocol configures sibling video models", async () => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce" });
    try {
        await page.goto(server.url.toString() + "?scenario=compatible-seedance");
        await page.getByText("选择你要使用的模型", { exact: true }).waitFor();

        // 在减少动态效果（Windows 常见设置）下，手动输入 ID 的类型下拉仍可在视口内展开并选择。
        await page.locator('input[aria-label="模型 ID"]').fill("doubao-seedance-2-0-mini-260615");
        await page.locator(".model-service-manual .ant-select").click();
        const popup = page.locator(".model-service-type-select-popup:not(.ant-select-dropdown-hidden)").last();
        await popup.waitFor();
        const box = (await popup.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeGreaterThanOrEqual(0);
        await popup.locator(".ant-select-item-option").filter({ hasText: "文本" }).click();
        await page.locator(".model-service-manual button").click();

        // 已添加列表里的模型也可以直接点行内类型下拉改成「视频」。
        const miniRow = page.locator(".model-service-model").filter({ hasText: "doubao-seedance-2-0-mini-260615" });
        await miniRow.waitFor();
        expect(await miniRow.locator(".model-service-kind").textContent()).toBe("文本");
        await miniRow.locator(".model-service-kind").click();
        await page.locator(".model-service-type-select-popup:not(.ant-select-dropdown-hidden)").last().locator(".ant-select-item-option").filter({ hasText: "视频" }).click();
        expect(await miniRow.locator(".model-service-kind").textContent()).toBe("视频");

        // 点「保存并使用」时若缺接口格式，自动弹出协议配置框；选一次协议即同步给同渠道未配置的同能力视频模型。
        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        await page.getByText("编辑模型使用配置").waitFor();
        await page.getByText("Volcengine Ark Seedance", { exact: true }).click();
        await page.getByRole("button", { name: /^完\s*成$/ }).click();
        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        await waitForSaved(page, 1, "同渠道多个视频模型同步协议后保存");
        expect((await savedOf(page))[0].profiles).toEqual([
            { model: "doubao-seedance-2-0-260128", capability: "video" },
            { model: "doubao-seedance-2-0-fast-260128", capability: "video" },
            { model: "doubao-seedance-2-0-mini-260615", capability: "video" },
        ]);
    } finally { await page.close(); }
}, 60000);

test("nested modal (unified settings -> model service) keeps type dropdowns above the second-level modal and hit-testable", async () => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce" });
    try {
        await page.goto(server.url.toString() + "?scenario=compatible-seedance&nested=1");
        await page.getByText("选择你要使用的模型", { exact: true }).waitFor();
        // 等待双层 Modal 挂载动画与初始焦点落定，还原真实用户交互时机。
        await page.waitForTimeout(350);

        // 验证确实是双层嵌套弹窗（内层 z-index >= 1200），复现统一设置中心里的真实层级。
        const modalZ = await page.locator(".model-service-modal .ant-modal-wrap").evaluate((el) => Number.parseInt(getComputedStyle(el).zIndex, 10));
        expect(modalZ).toBeGreaterThanOrEqual(1200);

        await page.locator('input[aria-label="模型 ID"]').fill("custom-video-nested");
        await page.locator(".model-service-manual .ant-select").click();
        const manualPopup = page.locator(".model-service-type-select-popup:not(.ant-select-dropdown-hidden)").last();
        await manualPopup.waitFor();
        const videoOption = manualPopup.locator(".ant-select-item-option").filter({ hasText: "视频" });
        await videoOption.waitFor();

        const manualLayerCheck = await videoOption.evaluate((optionEl) => {
            const popupEl = optionEl.closest(".model-service-type-select-popup") as HTMLElement;
            const selectEl = document.querySelector(".model-service-manual .ant-select") as HTMLElement;
            const rect = optionEl.getBoundingClientRect();
            const popupRect = popupEl.getBoundingClientRect();
            const selectRect = selectEl.getBoundingClientRect();
            const topEl = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return {
                popupZ: Number.parseInt(getComputedStyle(popupEl).zIndex, 10),
                hitInsidePopup: Boolean(topEl && popupEl.contains(topEl)),
                alignedX: Math.abs(popupRect.left - selectRect.left) <= 24,
            };
        });
        expect(manualLayerCheck.popupZ).toBeGreaterThan(modalZ);
        expect(manualLayerCheck.hitInsidePopup).toBe(true);
        expect(manualLayerCheck.alignedX).toBe(true);
        await shot(page, "09-nested-modal-type-dropdown");

        await videoOption.click();
        await page.locator(".model-service-manual button").click();
        const addedRow = page.locator(".model-service-model").filter({ hasText: "custom-video-nested" });
        await addedRow.waitFor();
        expect(await addedRow.locator(".model-service-kind").textContent()).toBe("视频");

        // 行内类型下拉在双层弹窗下同样浮在顶层并可切换。
        await addedRow.locator(".model-service-kind").click();
        const rowPopup = page.locator(".model-service-type-select-popup:not(.ant-select-dropdown-hidden)").last();
        await rowPopup.waitFor();
        const imageOption = rowPopup.locator(".ant-select-item-option").filter({ hasText: "图片" });
        await imageOption.waitFor();
        const rowHit = await imageOption.evaluate((optionEl) => {
            const popupEl = optionEl.closest(".model-service-type-select-popup") as HTMLElement;
            const rect = optionEl.getBoundingClientRect();
            const topEl = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return Boolean(topEl && popupEl.contains(topEl));
        });
        expect(rowHit).toBe(true);
        await imageOption.click();
        expect(await addedRow.locator(".model-service-kind").textContent()).toBe("图片");
    } finally { await page.close(); }
}, 60000);

test("pasting a full endpoint auto-sanitizes, fetches catalog, supports inline protocol selection, and renders cleanly in dark/mobile", async () => {
    const mockModels = [
        { id: "gpt-4.1", modelType: "text" },
        { id: "claude-sonnet-4-5", modelType: "text" },
        { id: "gpt-image-1", modelType: "image" },
        { id: "seedance-2-0-mini", modelType: "video" },
    ];
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, deviceScaleFactor: 2 });
    try {
        await page.route("**/api/ai/models", (route) => route.fulfill({ json: { code: 0, data: { models: mockModels }, msg: "ok" } }));
        await page.goto(server.url.toString() + "?scenario=new-service&nested=1");

        // 粘贴带完整接口路径且缺协议的地址，失焦后自动整理为基础地址并提示。
        const urlInput = page.locator('input[aria-label="服务地址"]');
        await urlInput.fill("relay.example.com/v1/chat/completions");
        await urlInput.blur();
        expect(await urlInput.inputValue()).toBe("https://relay.example.com/v1");
        await page.getByText("已自动整理为基础地址").waitFor();

        // 连接名称留空也会自动按域名生成占位名，只需再填 API Key 就能点「读取模型」。
        expect(await page.locator('input[aria-label="连接名称"]').getAttribute("placeholder")).toBe("relay.example.com");
        await page.locator('input[aria-label="API Key"]').fill("sk-beginner-123");
        await shot(page, "10a-step1-sanitized-light");

        await page.getByRole("button", { name: "读取模型", exact: true }).click();
        await page.getByText("选择你要使用的模型", { exact: true }).waitFor();
        await page.locator(".model-service-model").filter({ hasText: "gpt-4.1" }).waitFor();

        // 勾选文本 + 视频模型：视频模型直接在行内提示「需选接口」，无需去翻高级设置。
        await page.locator(".model-service-model").filter({ hasText: "gpt-4.1" }).click();
        const videoRow = page.locator(".model-service-model").filter({ hasText: "seedance-2-0-mini" });
        await videoRow.click();
        const needProtocolBtn = videoRow.getByRole("button", { name: "需选接口" });
        await needProtocolBtn.waitFor();
        await page.getByText("还有 1 个模型需选择接口格式，点击配置").waitFor();
        await shot(page, "10b-fetched-catalog-light");

        // 点行内「需选接口」一步直达协议选择，选完后按钮消失且可直接保存。
        await needProtocolBtn.click();
        await page.getByText("编辑模型使用配置").waitFor();
        await page.getByText("Volcengine Ark Seedance", { exact: true }).click();
        await page.getByRole("button", { name: /^完\s*成$/ }).click();
        expect(await videoRow.getByRole("button", { name: "需选接口" }).count()).toBe(0);

        // 切换「已选 2 个」胶囊只看已选模型。
        await page.getByRole("button", { name: "已选 2 个" }).click();
        expect(await page.locator(".model-service-model").count()).toBe(2);

        await page.getByRole("button", { name: "保存并使用", exact: true }).click();
        await waitForSaved(page, 1, "小白粘贴完整 URL 读取并保存");
        expect((await savedOf(page))[0]).toMatchObject({
            name: "relay.example.com",
            baseUrl: "https://relay.example.com/v1",
            apiKey: "sk-beginner-123",
            models: ["gpt-4.1", "seedance-2-0-mini"],
        });
    } finally { await page.close(); }

    // 暗色主题与 390px 窄屏视觉与无横向溢出校验。
    const darkPage = await browser.newPage({ viewport: { width: 1120, height: 900 }, deviceScaleFactor: 2 });
    try {
        await darkPage.route("**/api/ai/models", (route) => route.fulfill({ json: { code: 0, data: { models: mockModels }, msg: "ok" } }));
        await darkPage.goto(server.url.toString() + "?scenario=new-service&nested=1&theme=dark");
        await darkPage.locator('input[aria-label="服务地址"]').fill("https://relay.example.com/v1");
        await darkPage.locator('input[aria-label="API Key"]').fill("sk-dark-123");
        await darkPage.getByRole("button", { name: "读取模型", exact: true }).click();
        await darkPage.locator(".model-service-model").filter({ hasText: "seedance-2-0-mini" }).click();
        await darkPage.locator(".model-service-model").filter({ hasText: "gpt-4.1" }).click();
        await darkPage.waitForTimeout(200);
        await shot(darkPage, "11-fetched-catalog-dark");

        await darkPage.setViewportSize({ width: 390, height: 780 });
        await darkPage.waitForTimeout(150);
        const overflow = await darkPage.evaluate(() => {
            const modal = document.querySelector(".model-service-modal .ant-modal-container") as HTMLElement;
            return modal ? modal.scrollWidth - modal.clientWidth : 0;
        });
        expect(overflow).toBeLessThanOrEqual(1);
        await shot(darkPage, "12-fetched-catalog-mobile");
    } finally { await darkPage.close(); }
}, 60000);
